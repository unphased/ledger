import { expect, test } from 'claude-code/testing'

import { replaceTags, buildAutoTagPrompt, buildBackfillPrompt, buildTagPrompt, fromSnapshot, ledgerPath, mergeAutoTags, parseModelOutput, mergeTags, parseTagDocument, selectUntaggedItems, stripLedgerTrailer, tagsPath, transcriptPath, tagColor, tagScope, validateAutoTagOutput, validateBackfillOutput, validateTagOutput } from './ledger'
import type { Snapshot } from '../types'

test('backfill prompts bound exchanges and include prior thread context', async () => {
  const prompt = buildBackfillPrompt([
    { n: 3, prompt: '\n pasted request', finalText: 'Answer\n<!-- ledger {"gist":"ignore","thread":"Ignore"} -->' },
  ], 'Existing topic')

  expect(prompt).toContain('Previous thread label: Existing topic')
  expect(prompt).toContain('"n":3')
  expect(prompt).toContain('pasted request')
  expect(prompt).toContain('Answer')
  expect(prompt).not.toContain('<!-- ledger')
  expect(prompt).toContain('strict JSON')
})

test('model output parser accepts fenced JSON and extracts outer JSON from prose', async () => {
  const output = [{ n: 1, gist: 'One summary', thread: 'Topic' }]

  const json = JSON.stringify(output)
  expect(parseModelOutput(['```json', json, '```'].join('\n'))).toEqual(output)
  expect(parseModelOutput('Here is the result: ' + json + ' Done.')).toEqual(output)
  expect(parseModelOutput('Tags for [herdr]: ' + json)).toEqual(output)
  expect(parseModelOutput('Wrapper: {"tags":[]} (end)')).toEqual({ tags: [] })
})

test('backfill output accepts only valid batch entries', async () => {
  expect(validateBackfillOutput(JSON.stringify([
    { n: 2, gist: 'Summarized the release notes', thread: 'Release' },
    { n: 3, gist: 'One two three four five six seven eight nine ten eleven twelve thirteen', thread: 'Too long' },
    { n: 4, gist: 'Changed this repository tests', thread: 'Build' },
    { n: 4, gist: 'Duplicate row', thread: 'Build' },
    { n: 99, gist: 'Out of batch', thread: 'Other' },
    { n: 5, gist: 12, thread: 'Malformed' },
  ]), [2, 3, 4])).toEqual([
    { n: 2, gist: 'Summarized the release notes', thread: 'Release' },
    { n: 4, gist: 'Changed this repository tests', thread: 'Build' },
  ])
  expect(validateBackfillOutput('not json', [1])).toEqual([])
  const valid = JSON.stringify([{ n: 1, gist: 'A concise summary', thread: 'Topic' }])
  expect(validateBackfillOutput('```json ' + valid + ' ```', [1])).toEqual([
    { n: 1, gist: 'A concise summary', thread: 'Topic' },
  ])
  expect(validateBackfillOutput('Model response: ' + valid + ' Thanks.', [1])).toEqual([
    { n: 1, gist: 'A concise summary', thread: 'Topic' },
  ])
})

test('tag prompts follow free-form instructions and include existing names and thread context', async () => {
  const prompt = buildTagPrompt(
    'one tag per repo touched',
    [{ name: 'Cleanup', axis: 'work', exchanges: [1], asks: [] }],
    [{ n: 2, label: 'Update Herdr controls', thread: 'Terminal UX' }, { n: 3, label: 'Fix CLI parsing', thread: 'CLI' }],
    [{ id: 'open', text: 'Add tests' }],
    [{ id: 'closed', text: 'Ship release' }],
  )

  expect(prompt).toContain('one tag per repo touched')
  expect(prompt).toContain('free-form instruction')
  expect(prompt).toContain('names verbatim')
  expect(prompt).toContain('at most 12')
  expect(prompt).toContain('clearly matches')
  expect(prompt).toContain('Existing tags: ["Cleanup"]')
  expect(prompt).toContain('"n":2')
  expect(prompt).toContain('"gist":"Update Herdr controls"')
  expect(prompt).toContain('"thread":"Terminal UX"')
  expect(prompt).toContain('"id":"open"')
  expect(prompt).toContain('"id":"closed"')
})

test('tag output drops invalid members, empty and duplicate tags, and caps names', async () => {
  const text = JSON.stringify([
    { name: ' Build ', exchanges: [1, 1, 99, '2'], asks: ['open', 'unknown', 'open'] },
    { name: 'build', exchanges: [2], asks: [] },
    { name: 'Empty', exchanges: [99], asks: [] },
    { name: 'P'.repeat(80), exchanges: [2], asks: ['closed'] },
    { name: 'Malformed', exchanges: '1', asks: [] },
    { name: 'Extra', exchanges: [1], asks: [], axis: 'not part of model output' },
  ])

  expect(validateTagOutput(text, 'build vs plan', [1, 2], ['open', 'closed'])).toEqual([
    { name: 'Build', axis: 'build vs plan', exchanges: [1], asks: ['open'] },
    { name: 'P'.repeat(32), axis: 'build vs plan', exchanges: [2], asks: ['closed'] },
  ])
  expect(validateTagOutput('not JSON', 'axis', [1], [])).toEqual([])
  const valid = JSON.stringify([{ name: 'Build', exchanges: [1], asks: [] }])
  const expected = [{ name: 'Build', axis: 'axis', exchanges: [1], asks: [] }]
  expect(validateTagOutput('```json ' + valid + ' ```', 'axis', [1], [])).toEqual(expected)
  expect(validateTagOutput('Suggested tags: ' + valid + ' End.', 'axis', [1], [])).toEqual(expected)
  expect(validateTagOutput(valid, 'axis', [1], [])).toHaveLength(1)
})

test('tag output accepts one named tag, enumerations, and unions existing members', async () => {
  expect(validateTagOutput('[{"name":"bugs","exchanges":[1],"asks":[]}]', 'call it bugs', [1], [])).toEqual([
    { name: 'bugs', axis: 'call it bugs', exchanges: [1], asks: [] },
  ])

  const existing = [{ name: 'Cleanup', axis: 'maintenance', exchanges: [1], asks: ['old'] }]
  const reused = validateTagOutput(
    '[{"name":"cleanup","exchanges":[2],"asks":["new"]}]',
    'add worktree work to cleanup', [1, 2], ['old', 'new'], existing,
  )
  expect(mergeTags(existing, reused)).toEqual([
    { name: 'Cleanup', axis: 'maintenance', exchanges: [1, 2], asks: ['old', 'new'], color: 0 },
  ])

  expect(validateTagOutput(JSON.stringify([
    { name: 'Repo A', exchanges: [1], asks: [] },
    { name: 'Repo B', exchanges: [2], asks: [] },
  ]), 'one tag per repo touched', [1, 2], [])).toHaveLength(2)
  expect(validateTagOutput(JSON.stringify(Array.from({ length: 13 }, (_, index) => ({
    name: `Tag ${index}`,
    exchanges: [index + 1],
    asks: [],
  }))), 'one tag per item', Array.from({ length: 13 }, (_, index) => index + 1), [])).toHaveLength(12)
})

test('auto-tag candidates exclude reviewed items from the candidates', async () => {
  const exchanges = Array.from({ length: 45 }, (_, index) => ({ n: index + 1, label: `Exchange ${index + 1}` }))
  const candidates = selectUntaggedItems(exchanges, [
    { id: 'open', text: 'Open ask', n: 2 },
    { id: 'closed', text: 'Closed ask', n: 46, status: 'done' },
  ], [{ name: 'Existing', axis: 'work', exchanges: [1], asks: ['open'] }], {
    exchanges: Array.from({ length: 40 }, (_, index) => index + 1),
    asks: ['closed'],
  })

  expect(candidates).toEqual([
    { kind: 'exchange', n: 41, label: 'Exchange 41' },
    { kind: 'exchange', n: 42, label: 'Exchange 42' },
    { kind: 'exchange', n: 43, label: 'Exchange 43' },
    { kind: 'exchange', n: 44, label: 'Exchange 44' },
    { kind: 'exchange', n: 45, label: 'Exchange 45' },
  ])
})

test('auto-tag prompt includes existing names and axes and limits new labels', async () => {
  const prompt = buildAutoTagPrompt(
    [{ name: 'Build', axis: 'work', exchanges: [1], asks: [] }],
    [{ kind: 'ask', id: 'todo', text: 'Add tests', n: 2 }],
  )

  expect(prompt).toContain('Build')
  expect(prompt).toContain('work')
  expect(prompt).toContain('Add tests')
  expect(prompt).toContain('at most 3 new')
  expect(prompt).toContain('12 total')
  expect(prompt).toContain('healthy spread')
  expect(prompt).toContain('strict JSON')
})

test('auto-tag output reuses existing names verbatim and caps new tags and members', async () => {
  const existing = [{ name: 'Build', axis: 'work', exchanges: [1], asks: ['old'] }]
  const output = JSON.stringify([
    { name: 'Build', exchanges: [2, 99], asks: ['new', 'unknown'] },
    { name: 'build', exchanges: [3], asks: [] },
    { name: 'New', exchanges: [2, 3], asks: ['new'] },
    { name: 'Empty', exchanges: [99], asks: [] },
    { name: 'Extra', exchanges: [4], asks: [], axis: 'wrong shape' },
  ])

  expect(validateAutoTagOutput(output, existing, [2, 3, 4], ['new'])).toEqual([
    { name: 'Build', axis: 'work', exchanges: [2], asks: ['new'] },
    { name: 'New', axis: 'auto', exchanges: [3], asks: [] },
  ])
  const eleven = Array.from({ length: 11 }, (_, index) => ({ name: `Tag${index}`, axis: 'work', exchanges: [], asks: [] }))
  expect(validateAutoTagOutput(JSON.stringify([
    { name: 'NewA', exchanges: [1], asks: [] },
    { name: 'NewB', exchanges: [2], asks: [] },
  ]), eleven, [1, 2], [])).toHaveLength(1)
  const valid = '[{"name":"Build","exchanges":[2],"asks":[]}]'
  expect(validateAutoTagOutput('``` ' + valid + ' ```', existing, [2], [])).toEqual([
    { name: 'Build', axis: 'work', exchanges: [2], asks: [] },
  ])
  expect(validateAutoTagOutput('I assigned this item: ' + valid + ' Done.', existing, [2], [])).toEqual([
    { name: 'Build', axis: 'work', exchanges: [2], asks: [] },
  ])
})

test('auto-tag merge adds memberships without replacing existing axes or exceeding twelve tags', async () => {
  const existing = [
    { name: 'Build', axis: 'work', exchanges: [1], asks: ['a'] },
    { name: 'Plan', axis: 'phase', exchanges: [4], asks: [] },
  ]
  const merged = mergeAutoTags(existing, [
    { name: 'Build', axis: 'ignored', exchanges: [2, 1], asks: ['a', 'b'] },
    { name: 'Auto', axis: 'auto', exchanges: [3], asks: [] },
  ])

  expect(merged).toEqual([
    { name: 'Build', axis: 'work', exchanges: [1, 2], asks: ['a', 'b'], color: 0 },
    { name: 'Plan', axis: 'phase', exchanges: [4], asks: [], color: 1 },
    { name: 'Auto', axis: 'auto', exchanges: [3], asks: [], color: 2 },
  ])
  const full = Array.from({ length: 12 }, (_, index) => ({ name: `Tag${index}`, axis: 'work', exchanges: [], asks: [], color: index }))
  expect(mergeAutoTags(full, [{ name: 'Extra', axis: 'auto', exchanges: [1], asks: [] }])).toHaveLength(12)
})

test('tag palette has twelve distinct foregrounds and muted hover backgrounds', async () => {
  const colors = Array.from({ length: 12 }, (_, index) => tagColor(index))
  expect(colors).toEqual([
    { fg: '#89dceb', bg: '#395459' },
    { fg: '#a6e3a1', bg: '#435641' },
    { fg: '#f9e2af', bg: '#5d5646' },
    { fg: '#cba6f7', bg: '#4f435d' },
    { fg: '#89b4fa', bg: '#39475e' },
    { fg: '#f38ba8', bg: '#5b3a43' },
    { fg: '#fab387', bg: '#5e4739' },
    { fg: '#94e2d5', bg: '#3d5652' },
    { fg: '#f38b8b', bg: '#5b3a3a' },
    { fg: '#b4befe', bg: '#474a5f' },
    { fg: '#74c7ec', bg: '#334d59' },
    { fg: '#f2cdcd', bg: '#5b4f4f' },
  ])
  expect(new Set(colors.map(color => color.fg)).size).toBe(12)
})

test('legacy tags get least-used colors in list order and retain them when reloaded', async () => {
  const document = { tags: [
    { name: 'First', axis: 'a', exchanges: [1], asks: [] },
    { name: 'Stored', axis: 'b', exchanges: [2], asks: [], color: 1 },
    { name: 'Third', axis: 'c', exchanges: [3], asks: [] },
  ] }
  const parsed = parseTagDocument(JSON.stringify(document), [1, 2, 3], [])

  expect(parsed.tags.map(tag => tag.color)).toEqual([0, 1, 2])
  expect(parseTagDocument(JSON.stringify(parsed), [1, 2, 3], []).tags).toEqual(parsed.tags)
})

test('tag documents parse and validate reviewed exchange and ask ids', async () => {
  expect(parseTagDocument(JSON.stringify({ tags: [], reviewed: { exchanges: [2, 2, 99, '1'], asks: ['ok', 'missing', 'ok'] } }), [1, 2], ['ok']))
    .toEqual({ tags: [], auto: false, reviewed: { exchanges: [2], asks: ['ok'] } })
  expect(parseTagDocument('{"tags":[]}', [1], []).reviewed).toEqual({ exchanges: [], asks: [] })
})

test('manual tag merge assigns least-used colors and preserves a same-name color', async () => {
  const existing = [
    { name: 'First', axis: 'a', exchanges: [1], asks: [], color: 3 },
    { name: 'Second', axis: 'b', exchanges: [2], asks: [], color: 4 },
    { name: 'Keep', axis: 'c', exchanges: [3], asks: [], color: 8 },
  ]
  const merged = mergeTags(existing, [
    { name: 'keep', axis: 'ignored', exchanges: [4], asks: [], color: 2 },
    { name: 'New', axis: 'd', exchanges: [5], asks: [] },
    { name: 'Next', axis: 'd', exchanges: [6], asks: [] },
  ])

  expect(merged.map(tag => tag.color)).toEqual([3, 4, 8, 0, 1])
  expect(merged[2]).toEqual({ name: 'Keep', axis: 'c', exchanges: [3, 4], asks: [], color: 8 })
})

test('stripLedgerTrailer removes only standalone trailers outside code fences', () => {
  const input = `Reply with exactly three lines: \`hello\`, then \`<!-- ledger {"gist":"code"} -->\`, then \`bye\`.
Inline <!-- ledger {"gist":"prose"} --> in prose stays visible.
\`\`\`md
<!-- ledger {"gist":"fenced"} -->
\`\`\`
Before trailer.
  <!-- ledger {"gist":"real"} -->  
After trailer.`
  const expected = `Reply with exactly three lines: \`hello\`, then \`<!-- ledger {"gist":"code"} -->\`, then \`bye\`.
Inline <!-- ledger {"gist":"prose"} --> in prose stays visible.
\`\`\`md
<!-- ledger {"gist":"fenced"} -->
\`\`\`
Before trailer.
After trailer.`
  expect(stripLedgerTrailer(input)).toBe(expected)
})

test('tag scopes are control-free, at most 64 code units, and colors are stable', async () => {
  const scope = tagScope(`control\n${'😀'.repeat(40)}`)

  expect(scope.startsWith('tag:')).toBe(true)
  expect(scope.length).toBeLessThanOrEqual(64)
  expect(scope).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
})

test('tag data is stored beside the ledger file', async () => {
  expect(tagsPath({ ledgerDir: '/l', xdgStateHome: '/x', home: '/h' }, 's')).toBe('/l/s.tags.json')
  expect(tagsPath({ xdgStateHome: '/x', home: '/h' }, 's')).toBe('/x/ledger/s.tags.json')
  expect(tagsPath({ home: '/h' }, 's')).toBe('/h/.local/state/ledger/s.tags.json')
})

test('the ledger and transcript paths follow their respective config roots', async () => {
  expect(ledgerPath({ ledgerDir: '/l', xdgStateHome: '/x', home: '/h' }, 's')).toBe('/l/s.jsonl')
  expect(ledgerPath({ xdgStateHome: '/x', home: '/h' }, 's')).toBe('/x/ledger/s.jsonl')
  expect(ledgerPath({ home: '/h' }, 's')).toBe('/h/.local/state/ledger/s.jsonl')
  expect(transcriptPath({ configDir: '/cfg' }, '/Users/a/b_c', 's')).toBe('/cfg/projects/-Users-a-b-c/s.jsonl')
  expect(transcriptPath({ home: '/h' }, '/', 's')).toBe('/h/.claude/projects/-/s.jsonl')
})

test('auto-tag candidates include every unreviewed untagged item, like a manual tag-by run', async () => {
  const exchanges = Array.from({ length: 120 }, (_, index) => ({ n: index + 1, label: `Exchange ${index + 1}` }))
  const candidates = selectUntaggedItems(exchanges, [], [], { exchanges: [], asks: [] })
  expect(candidates).toHaveLength(120)
  expect(candidates.at(-1)).toEqual({ kind: 'exchange', n: 120, label: 'Exchange 120' })
})

test('replaceTags swaps the whole set, keeping colors by name or rename and clearing review only for new names', async () => {
  const existing = [
    { name: 'Build', axis: 'work', exchanges: [1], asks: [], color: 3 },
    { name: 'Plan', axis: 'work', exchanges: [2], asks: [], color: 5 },
  ]
  const reviewed = { exchanges: [4], asks: ['z'] }
  const out = replaceTags(existing, reviewed, [
    { name: 'build', exchanges: [1, 2, 99], asks: ['a'] },
    { name: 'Roadmap', from: 'Plan', exchanges: [2], asks: [] },
    { name: 'Empty', exchanges: [], asks: [] },
  ], [1, 2, 3, 4], ['a', 'z'])
  expect(out.tags).toEqual([
    { name: 'Build', axis: 'work', exchanges: [1, 2], asks: ['a'], color: 3 },
    { name: 'Roadmap', axis: 'work', exchanges: [2], asks: [], color: 5 },
  ])
  // A rename is not a new topic, but Roadmap is a new name, so stragglers get another look.
  expect(out.reviewed).toEqual({ exchanges: [], asks: [] })
  expect(replaceTags(existing, reviewed, [{ name: 'Build', exchanges: [1], asks: [] }], [1], []).reviewed).toEqual(reviewed)
  const fresh = replaceTags([], reviewed, [{ name: 'New', axis: 'mine', exchanges: [1], asks: [] }], [1], [])
  expect(fresh.tags).toEqual([{ name: 'New', axis: 'mine', exchanges: [1], asks: [], color: 0 }])
})

const fixtureSnapshot = (source: Snapshot): Snapshot => {
  const exchanges = source.exchanges.map(exchange => ({
    ...exchange,
    turns: (exchange.turns ?? [{ k: 1, trigger: 'you' as const, startId: exchange.promptId, finalId: exchange.finalId }])
      .map(turn => ({ ...turn, hasTrailer: turn.gist !== undefined, items: [] })),
  }))
  const threads: NonNullable<Snapshot['threads']> = []
  for (const exchange of exchanges) {
    const label = exchange.pending ? '(not yet in ledger)' : exchange.thread ?? ''
    const previous = threads.at(-1)
    if (previous?.label === label) previous.exchanges.push(exchange.n)
    else threads.push({ label, exchanges: [exchange.n] })
  }
  return { ...source, exchanges, items: source.items.map(item => ({ ...item, events: [],
    turns: [...new Set(item.history.map(event => `${event.n}:${event.k ?? 1}`))] })), threads }
}

const snapshot: Snapshot = fixtureSnapshot({
  v: 1,
  session: { id: 's1', harness: 'claude', transcript: '/tmp/s1.jsonl', title: 'Current title' },
  exchanges: [
    {
      n: 1, promptId: 'p1', finalId: 'a1', prompt: 'First request', gist: 'First gist',
      thread: 'Build', pending: false, finalLast: 'First answer',
      turns: [{ k: 1, trigger: 'you', startId: 'p1', finalId: 'a1', inputs: [
        { uuid: 'q1', kind: 'you', text: 'Mid-turn question' },
      ] }],
    },
    { n: 2, promptId: 'p2', finalId: null, prompt: 'Follow-up', gist: '', thread: 'Build', pending: true },
  ],
  items: [{
    id: 'task', on: 'done', text: 'Finish task', n: 1, changedN: 2,
    history: [{ n: 1, k: 1, on: 'agent', text: 'Finish task' }, { n: 2, k: 1, on: 'done' }],
  }],
  compactions: [],
  titles: [{ n: 0, title: 'Auto title', by: 'auto' }],
})

test('fromSnapshot ignores anomaly metadata', async () => {
  const withAnomalies = { ...snapshot, anomalies: [{ kind: 'malformed-trailer', detail: 'ignored metadata' }] }
  expect(fromSnapshot(withAnomalies)).toEqual(fromSnapshot(snapshot))
})

test('fromSnapshot accepts optional lineage metadata and rejects malformed parents', async () => {
  const continued = structuredClone(snapshot) as Snapshot
  ;(continued.session as Snapshot['session'] & { parents?: { id: string; transcript: string }[] }).parents = [
    { id: 'parent', transcript: '/tmp/parent.jsonl' },
  ]
  expect(fromSnapshot(continued).count).toBe(2)
  const invalid = structuredClone(continued) as unknown as { session: { parents: unknown } }
  invalid.session.parents = [{ id: 'parent' }]
  expect(() => fromSnapshot(invalid)).toThrow('Invalid ledger snapshot')
})

test('fromSnapshot projects Rust turn and item history details into pane state', async () => {
  const ledger = fromSnapshot(snapshot)
  expect(ledger.title).toBe('Current title')
  expect(ledger.count).toBe(2)
  expect(ledger.threads.map(thread => [thread.label, thread.exchanges.map(exchange => exchange.n)])).toEqual([
    ['Build', [1]],
    ['(not yet in ledger)', [2]],
  ])
  expect(ledger.threads[0]!.exchanges[0]!.turns?.[0]?.inputs).toEqual([
    { uuid: 'q1', kind: 'you', text: 'Mid-turn question' },
  ])
  expect(ledger.closed).toEqual([{
    id: 'task', text: 'Finish task', n: 1, promptId: 'p1', status: 'done',
    closedN: 2, closedPromptId: 'p2',
  }])
  expect(ledger.items?.[0]?.history.map(event => event.k)).toEqual([1, 1])
})

test('fromSnapshot preserves open, reopened and closed item provenance with metadata', async () => {
  const input: Snapshot = fixtureSnapshot({
    v: 1,
    session: { id: 's2', harness: 'claude', transcript: '/tmp/s2.jsonl', title: 'Snapshot title' },
    exchanges: [
      { n: 1, promptId: 'p1', finalId: 'f1', prompt: 'One', gist: 'One', pending: false },
      { n: 2, promptId: 'p2', finalId: 'f2', prompt: 'Two', gist: 'Two', pending: false },
      { n: 3, promptId: 'p3', finalId: 'f3', prompt: 'Three', gist: 'Three', pending: false },
      { n: 4, promptId: 'p4', finalId: 'f4', prompt: 'Four', gist: 'Four', pending: false },
    ],
    items: [
      { id: 'agent', on: 'agent', text: 'Agent', n: 1, changedN: 1, history: [{ n: 1, on: 'agent', text: 'Agent' }] },
      { id: 'working', on: 'working', text: 'Working', n: 2, changedN: 2, history: [{ n: 2, on: 'working', text: 'Working' }] },
      { id: 'user', on: 'user', text: 'User', n: 3, changedN: 3, history: [{ n: 3, on: 'user', text: 'User' }] },
      { id: 'reopened', on: 'working', text: 'Reopened', n: 1, changedN: 3, history: [
        { n: 1, on: 'agent', text: 'Reopened' }, { n: 2, on: 'done' }, { n: 3, on: 'working' },
      ] },
      { id: 'closed-one', on: 'done', text: 'First closed', n: 1, changedN: 4, history: [
        { n: 1, on: 'agent', text: 'First closed' }, { n: 4, on: 'done' },
      ] },
      { id: 'closed-two', on: 'dropped', text: 'Second closed', n: 2, changedN: 4, history: [
        { n: 2, on: 'agent', text: 'Second closed' }, { n: 4, on: 'dropped' },
      ] },
      { id: 'closed-earlier', on: 'done', text: 'Earlier close', n: 3, changedN: 3, history: [
        { n: 3, on: 'agent', text: 'Earlier close' }, { n: 3, on: 'done' },
      ] },
    ],
    compactions: [{ n: 2, trigger: 'manual', preTokens: 300000, postTokens: 12000 }],
    titles: [{ n: 3, title: 'Renamed', by: 'you' }],
  })

  const ledger = fromSnapshot(input)
  expect(ledger.open).toEqual([
    { id: 'agent', text: 'Agent', n: 1, promptId: 'p1', on: 'agent' },
    { id: 'working', text: 'Working', n: 2, promptId: 'p2', on: 'working' },
    { id: 'user', text: 'User', n: 3, promptId: 'p3', on: 'user' },
    { id: 'reopened', text: 'Reopened', n: 3, promptId: 'p3', on: 'working' },
  ])
  expect(ledger.closed).toEqual([
    { id: 'closed-two', text: 'Second closed', n: 2, promptId: 'p2', status: 'dropped', closedN: 4, closedPromptId: 'p4', closedFinalId: 'f4' },
    { id: 'closed-one', text: 'First closed', n: 1, promptId: 'p1', status: 'done', closedN: 4, closedPromptId: 'p4', closedFinalId: 'f4' },
    { id: 'closed-earlier', text: 'Earlier close', n: 3, promptId: 'p3', status: 'done', closedN: 3, closedPromptId: 'p3', closedFinalId: 'f3' },
  ])
  expect(ledger.compactions).toEqual(input.compactions)
  expect(ledger.titles).toEqual(input.titles)
})
