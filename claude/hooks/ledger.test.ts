import { expect, test } from 'claude-code/testing'

import { replaceTags, buildAutoTagPrompt, buildBackfillPrompt, buildTagPrompt, fromSnapshot, ledgerPath, mergeAutoTags, parseFilteredRows, parseLedger, parseModelOutput, parseTranscriptRows, mergeTags, parseTagDocument, selectUntaggedItems, stripLedgerTrailer, tagsPath, toSnapshot, transcriptPath, tagColor, tagScope, validateAutoTagOutput, validateBackfillOutput, validateTagOutput } from './ledger'
import annotationPrecedence from '../../fixtures/annotation-precedence/expected.json'
import filterAndTitles from '../../fixtures/filter-and-titles/expected.json'
import kitchenSink from '../../fixtures/kitchen-sink/expected.json'
import legacySettlement from '../../fixtures/legacy-settlement/expected.json'
import replayBasics from '../../fixtures/replay-basics/expected.json'
import stateTransitions from '../../fixtures/state-transitions/expected.json'
import trailerMerging from '../../fixtures/trailer-merging/expected.json'
import visibleText from '../../fixtures/visible-text/expected.json'

const line = (o: object) => JSON.stringify({ v: 1, ...o })
const row = (uuid: string, kind: 'prompt' | 'assistant', text: string) => ({ uuid, kind, text })
const compact = (uuid: string, trigger: 'auto' | 'manual', preTokens: number, postTokens: number) => ({ uuid, kind: 'compact' as const, trigger, preTokens, postTokens })

const transcript = [
  { type: 'user', uuid: 'p1', isSidechain: false, message: { role: 'user', content: 'First request' } },
  { type: 'assistant', uuid: 'f1', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'Thinking' }, { type: 'text', text: ' first answer' }] } },
  { type: 'user', uuid: 'meta', isMeta: true, message: { role: 'user', content: 'injected' } },
  { type: 'user', uuid: 'summary', isCompactSummary: true, message: { role: 'user', content: 'summary' } },
  { type: 'user', uuid: 'side', isSidechain: true, message: { role: 'user', content: 'sidechain' } },
  { type: 'user', uuid: 'notify', message: { role: 'user', content: '<task-notification>done</task-notification>' } },
  { type: 'user', uuid: 'interrupted', message: { role: 'user', content: '[Request interrupted by user]' } },
  { type: 'user', uuid: 'reminder', message: { role: 'user', content: '<system-reminder>context</system-reminder>' } },
  { type: 'user', uuid: 'local', message: { role: 'user', content: '<local-command-stdout>ok' } },
  { type: 'user', uuid: 'command', message: { role: 'user', content: '<command-name>compact' } },
  { type: 'user', uuid: 'bash', message: { role: 'user', content: '<bash-input>pwd' } },
  { type: 'user', uuid: 'pasted', message: { role: 'user', content: '<pasted_content>actual user text' } },
  { type: 'user', uuid: 'tool-result', message: { role: 'user', content: [{ type: 'tool_result', content: 'not a prompt' }] } },
  { type: 'user', uuid: 'mixed-tool-result', message: { role: 'user', content: [{ type: 'text', text: 'also not a prompt' }, { type: 'tool_result', content: 'tool output' }] } },
  { type: 'user', uuid: 'attachment', message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'invented' } }] } },
  { type: 'user', uuid: 'empty', message: { role: 'user', content: '' } },
  { type: 'assistant', uuid: 'side-answer', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'ignored' }] } },
  { type: 'assistant', uuid: 'answer', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'A'.repeat(1600) }] } },
].map(value => JSON.stringify(value)).join('\n')

test('JSONL rows filter prompts and assistant text using transcript fields', async () => {
  const rows = parseTranscriptRows(transcript)

  expect(rows.map(row => row.kind === 'title' ? [row.kind, row.title] : row.kind === 'compact' ? [row.uuid, row.kind] : [row.uuid, row.kind, row.text.length, row.text.slice(0, 24)])).toEqual([
    ['p1', 'prompt', 13, 'First request'],
    ['f1', 'assistant', 21, 'Thinking first answer'],
    ['pasted', 'prompt', 32, '<pasted_content>actual u'],
    ['attachment', 'prompt', 12, '[attachment]'],
    ['empty', 'prompt', 12, '[attachment]'],
    ['answer', 'assistant', 1500, 'AAAAAAAAAAAAAAAAAAAAAAAA'],
  ])
})

test('jq output rows are validated and a truncated last row is ignored', async () => {
  expect(parseFilteredRows([
    JSON.stringify({ uuid: 'p1', kind: 'prompt', text: 'Question' }),
    JSON.stringify({ uuid: 'c1', kind: 'compact', trigger: 'auto', preTokens: 427000, postTokens: 14000 }),
    JSON.stringify({ uuid: 'c2', kind: 'compact', trigger: 'unknown', preTokens: 427000, postTokens: 14000 }),
    '{torn',
    JSON.stringify({ uuid: 'a1', kind: 'unknown', text: 'Nope' }),
  ].join('\n'))).toEqual([
    { uuid: 'p1', kind: 'prompt', text: 'Question' },
    compact('c1', 'auto', 427000, 14000),
  ])
})

test('transcript rows derive exchanges, final UUIDs, prompt labels, and compaction positions', async () => {
  const rows = [
    row('p1', 'prompt', '\n  First request  \nsecond line'),
    row('a1', 'assistant', 'First answer'),
    compact('c1', 'auto', 427000, 14000),
    row('a2', 'assistant', 'Final answer'),
    row('p2', 'prompt', 'Follow-up'),
    row('p3', 'prompt', 'Still pending\nextra'),
  ]
  const ledger = parseLedger('', rows)
  const exchanges = ledger.threads.flatMap(thread => thread.exchanges)

  expect(ledger.count).toBe(3)
  expect(exchanges.map(({ n, promptId, finalId }) => [n, promptId, finalId])).toEqual([
    [1, 'p1', 'a2'],
    [2, 'p2', null],
    [3, 'p3', null],
  ])
  expect(exchanges[2]!.pending).toBe(true)
  expect(exchanges[0]!.promptText).toBe('First request')
  expect(exchanges[0]!.prompt).toBe('\n  First request  \nsecond line')
  expect(exchanges[2]!.promptText).toBe('Still pending')
  expect(ledger.compactions).toEqual([{ n: 1, trigger: 'auto', preTokens: 427000, postTokens: 14000 }])
  expect(ledger.threads.map(thread => thread.label)).toEqual(['(not yet in ledger)'])
})

test('latest matching file annotation wins over transcript trailers; unknown ids are dropped', async () => {
  const trailer = (gist: string, thread: string) => `<!-- ledger ${JSON.stringify({ gist, thread })} -->`
  const rows = [
    row('p1', 'prompt', 'First'),
    row('a1', 'assistant', `Draft\n${trailer('early', 'Early')}`),
    row('a2', 'assistant', `Final\n${trailer('latest trailer', 'Trailer thread')}`),
    row('p2', 'prompt', 'Second'),
    row('a3', 'assistant', `Second answer\n${trailer('from trailer', 'Trailer thread')}`),
    row('p3', 'prompt', 'Third'),
  ]
  const ledger = parseLedger([
    line({ prompt_id: 'p1', gist: 'old file', thread: 'Old file thread' }),
    line({ prompt_id: 'orphan', gist: 'ignore this' }),
    line({ prompt_id: 'p1', gist: 'latest file' }),
  ].join('\n'), rows)
  const exchanges = ledger.threads.flatMap(thread => thread.exchanges)

  expect(ledger.count).toBe(3)
  expect(exchanges.map(({ promptId, gist, thread, pending }) => [promptId, gist, thread, pending])).toEqual([
    ['p1', 'latest file', '', false],
    ['p2', 'from trailer', 'Trailer thread', false],
    ['p3', '', 'Trailer thread', true],
  ])
  expect(exchanges[0]!.finalId).toBe('a2')
})

test('thread is carried forward when an annotation omits it', async () => {
  const ledger = parseLedger([
    line({ prompt_id: 'p1', thread: 'Carried' }),
    line({ prompt_id: 'p2', gist: 'No explicit thread' }),
  ].join('\n'), [
    row('p1', 'prompt', 'First'),
    row('p2', 'prompt', 'Second'),
  ])
  const exchanges = ledger.threads.flatMap(thread => thread.exchanges)

  expect(exchanges.map(exchange => exchange.thread)).toEqual(['Carried', 'Carried'])
  expect(ledger.threads.map(thread => thread.label)).toEqual(['Carried'])
})

test('file annotations replay asks and titles; asks stay open until settled, however old', async () => {
  const lines = [
    line({ prompt_id: 'p1', gist: '', thread: 'T', asks: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], title: 'First' }),
    line({ prompt_id: 'p2', gist: '', thread: 'T', updates: [{ id: 'a', status: 'done' }], title: 'Latest' }),
  ]
  for (let n = 3; n <= 20; n++) {
    lines.push(line({ prompt_id: `p${n}`, thread: 'T', asks: n === 3 ? [{ id: 'c', text: 'C' }] : [] }))
  }
  const ledger = parseLedger(lines.join('\n'), Array.from({ length: 20 }, (_, i) => row(`p${i + 1}`, 'prompt', `Prompt ${i + 1}`)))

  expect(ledger.title).toBe('Latest')
  expect(ledger.open).toEqual([
    { id: 'b', text: 'B', n: 1, promptId: 'p1', on: 'agent' },
    { id: 'c', text: 'C', n: 3, promptId: 'p3', on: 'agent' },
  ])
})

test('live transcript trailers remain authoritative over backfill annotations', async () => {
  const ledger = parseLedger([
    line({ prompt_id: 'p0', n: 1, gist: 'Earlier', thread: 'Current topic', asks: [{ id: 'older', text: 'Earlier ask' }] }),
    line({ prompt_id: 'p1', n: 2, gist: 'Backfilled summary', thread: 'Backfilled topic', source: 'backfill' }),
  ].join('\n'), [
    row('p0', 'prompt', 'Earlier question'),
    row('a0', 'assistant', 'Earlier answer'),
    row('p1', 'prompt', 'Question'),
    row('a1', 'assistant', `Answer\n<!-- ledger ${JSON.stringify({ gist: 'Current summary', thread: 'Current topic', updates: [{ id: 'older', status: 'done' }], asks: [{ id: 'keep', text: 'Preserve this ask' }], title: 'Current title' })} -->`),
  ])

  expect(ledger.threads.flatMap(thread => thread.exchanges)[1]!.gist).toBe('Current summary')
  expect(ledger.title).toBe('Current title')
  expect(ledger.open.map(ask => ask.id)).toEqual(['keep'])
})

test('a transcript trailer can carry title, asks, and updates', async () => {
  const annotation = { gist: 'Trailer gist', title: 'A title', asks: [{ id: 'ask', text: 'Follow up' }] }
  const ledger = parseLedger('', [
    row('p1', 'prompt', 'Question'),
    row('a1', 'assistant', `Answer\n<!-- ledger ${JSON.stringify(annotation)} -->`),
    row('p2', 'prompt', 'Next'),
    row('a2', 'assistant', `<!-- ledger ${JSON.stringify({ updates: [{ id: 'ask', status: 'done' }] })} -->`),
  ])
  const exchanges = ledger.threads.flatMap(thread => thread.exchanges)

  expect(exchanges[0]!.gist).toBe('Trailer gist')
  expect(ledger.title).toBe('A title')
  expect(ledger.open).toEqual([])
})

test('documenting an ask keeps it open; a text update points it at the doc', async () => {
  const trailer = (o: object) => `<!-- ledger ${JSON.stringify(o)} -->`
  const ledger = parseLedger('', [
    row('p1', 'prompt', 'Plan tags and port'),
    row('a1', 'assistant', trailer({ asks: [{ id: 'tags', text: 'Tag chips' }, { id: 'port', text: 'Pi port' }] })),
    row('p2', 'prompt', 'Write it down'),
    row('a2', 'assistant', trailer({ updates: [{ id: 'tags', text: 'Build out plans/tags.md' }, { id: 'port', status: 'parked' }] })),
  ])

  expect(ledger.open.map(ask => [ask.id, ask.text, ask.on])).toEqual([['tags', 'Build out plans/tags.md', 'agent'], ['port', 'Pi port', 'agent']])
})

test('settled asks retain their raised and closing exchange details, newest first', async () => {
  const trailer = (o: object) => `<!-- ledger ${JSON.stringify(o)} -->`
  const ledger = parseLedger('', [
    row('p1', 'prompt', 'Raise both asks'),
    row('a1', 'assistant', trailer({ asks: [{ id: 'tags', text: 'Tag chips' }, { id: 'api', text: 'Document API' }] })),
    row('p2', 'prompt', 'Point tags to the plan'),
    row('a2', 'assistant', trailer({ updates: [{ id: 'tags', text: 'Tag chips in plans' }] })),
    row('p3', 'prompt', 'Finish tags'),
    row('a3', 'assistant', trailer({ updates: [{ id: 'tags', status: 'done' }] })),
    row('p4', 'prompt', 'Decline API work'),
    row('a4', 'assistant', trailer({ updates: [{ id: 'api', status: 'declined' }] })),
  ])

  expect(ledger.open).toEqual([])
  expect(ledger.closed).toEqual([
    { id: 'api', text: 'Document API', n: 1, promptId: 'p1', status: 'dropped', closedN: 4, closedPromptId: 'p4', closedFinalId: 'a4' },
    { id: 'tags', text: 'Tag chips in plans', n: 1, promptId: 'p1', status: 'done', closedN: 3, closedPromptId: 'p3', closedFinalId: 'a3' },
  ])
})

test('closed items tied by closing exchange sort by most recently raised first', async () => {
  const ledger = parseLedger('', [
    row('p1', 'prompt', 'Raise older ask'),
    row('a1', 'assistant', '<!-- ledger {"asks":[{"id":"older","text":"Older ask"}]} -->'),
    row('p2', 'prompt', 'Raise newer ask'),
    row('a2', 'assistant', '<!-- ledger {"asks":[{"id":"newer","text":"Newer ask"}]} -->'),
    row('p3', 'prompt', 'Close both asks'),
    row('a3', 'assistant', '<!-- ledger {"updates":[{"id":"older","status":"done"},{"id":"newer","status":"answered"}]} -->'),
  ])

  expect(ledger.closed.map(ask => [ask.id, ask.n, ask.closedN])).toEqual([
    ['newer', 2, 3],
    ['older', 1, 3],
  ])
})

test('closed items are never culled, regardless of age', async () => {
  const lines = [
    line({ prompt_id: 'p1', asks: [{ id: 'old', text: 'Old ask' }] }),
    line({ prompt_id: 'p2', updates: [{ id: 'old', status: 'done' }], asks: [{ id: 'recent', text: 'Recent ask' }] }),
    line({ prompt_id: 'p3', updates: [{ id: 'recent', status: 'answered' }] }),
  ]
  for (let n = 4; n <= 102; n++) lines.push(line({ prompt_id: `p${n}` }))
  const ledger = parseLedger(lines.join('\n'), Array.from({ length: 102 }, (_, i) => row(`p${i + 1}`, 'prompt', `Prompt ${i + 1}`)))

  expect(ledger.closed.map(ask => [ask.id, ask.status, ask.closedN])).toEqual([['recent', 'done', 3], ['old', 'done', 2]])
})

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

test('stripLedgerTrailer removes standalone and inline trailer spans', async () => {
  expect(stripLedgerTrailer(`Reply
<!-- ledger {"gist":"hidden"} -->
Next`)).toBe(`Reply
Next`)
  expect(stripLedgerTrailer('Away recap <!-- ledger {"gist":"hidden"} --> continues')).toBe('Away recap continues')
  expect(stripLedgerTrailer(`  indented\n<!-- ledger {"gist":"hidden"} -->\n  still  spaced`)).toBe(`  indented\n  still  spaced`)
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

test('all standalone trailers merge without relabeling gist or thread and title is last-wins', async () => {
  const trailer = (value: object) => `<!-- ledger ${JSON.stringify(value)} -->`
  const ledger = parseLedger('', [
    row('p91', 'prompt', 'Shape'),
    row('a91', 'assistant', `First reply\n${trailer({ gist: 'Gist A', thread: 'Thread X', title: 'Title A', items: [{ id: 'a', on: 'done', text: 'Item A' }] })}`),
    row('a92', 'assistant', `Second reply\n${trailer({ gist: 'Gist B', thread: 'Thread Y', title: 'Title B', items: [{ id: 'b', on: 'agent', text: 'Item B' }] })}`),
  ])
  const exchange = ledger.threads.flatMap(thread => thread.exchanges)[0]!

  expect([exchange.gist, exchange.thread, ledger.title]).toEqual(['Gist A', 'Thread X', 'Title B'])
  expect(ledger.closed.map(({ id, status, closedN }) => [id, status, closedN])).toEqual([['a', 'done', 1]])
  expect(ledger.open).toEqual([{ id: 'b', on: 'agent', text: 'Item B', n: 1, promptId: 'p91' }])
})

test('quoted and fenced trailer examples do not annotate an exchange', async () => {
  const rows = [
    row('p1', 'prompt', 'Question'),
    row('a1', 'assistant', [
      'This example is inline <!-- ledger {"gist":"quoted"} --> only.',
      '```',
      '<!-- ledger {"gist":"fenced"} -->',
      '```',
    ].join('\n')),
  ]
  const exchange = parseLedger('', rows).threads.flatMap(thread => thread.exchanges)[0]!
  expect(exchange.gist).toBe('')
  expect(exchange.pending).toBe(true)
})

test('v1 asks and updates migrate to item states while preserving open text edits', async () => {
  const ledger = parseLedger([
    line({ prompt_id: 'p1', asks: [
      { id: 'done', text: 'Done item' }, { id: 'answered', text: 'Answered item' },
      { id: 'declined', text: 'Declined item' }, { id: 'superseded', text: 'Superseded item' },
      { id: 'parked', text: 'Parked item' }, { id: 'text-only', text: 'Text item' },
    ] }),
    line({ prompt_id: 'p2', updates: [
      { id: 'done', status: 'done' }, { id: 'answered', status: 'answered' },
      { id: 'declined', status: 'declined' }, { id: 'superseded', status: 'superseded' },
      { id: 'parked', status: 'parked', text: 'Still parked' }, { id: 'text-only', text: 'Still open' },
    ] }),
  ].join('\n'), [row('p1', 'prompt', 'First'), row('p2', 'prompt', 'Second')])

  expect(ledger.open).toEqual([
    { id: 'parked', on: 'agent', text: 'Still parked', n: 1, promptId: 'p1' },
    { id: 'text-only', on: 'agent', text: 'Still open', n: 1, promptId: 'p1' },
  ])
  expect(ledger.closed.map(({ id, status }) => [id, status])).toEqual([
    ['done', 'done'], ['answered', 'done'], ['declined', 'dropped'], ['superseded', 'dropped'],
  ])
})

test('new items need text and entries need a valid on state', async () => {
  const ledger = parseLedger('', [
    row('p1', 'prompt', 'Question'),
    row('a1', 'assistant', '<!-- ledger {"items":[{"id":"no-text","on":"agent"},{"id":"no-on","text":"No state"},{"id":"bad-on","on":"parked","text":"Bad state"},{"id":"valid","on":"user","text":"Wait"}]} -->'),
  ])
  expect(ledger.open).toEqual([{ id: 'valid', on: 'user', text: 'Wait', n: 1, promptId: 'p1' }])
})

test('interrupted prompt rows are excluded by the JSONL parser and exchange replay', async () => {
  const rows = parseTranscriptRows(JSON.stringify({
    type: 'user', uuid: 'interrupted', message: { role: 'user', content: '[Request interrupted by user]' },
  }))
  expect(rows).toEqual([])
  expect(parseLedger('', rows).count).toBe(0)
})

test('raw transcript parsing preserves every outside-fence trailer before clipping', async () => {
  const reply = `${'x'.repeat(1600)}\n<!-- ledger {"gist":"early"} -->\n\`\`\`\n<!-- ledger {"gist":"fenced"} -->\n\`\`\`\n${'y'.repeat(1600)}\n<!-- ledger {"thread":"latest"} -->`
  const rows = parseTranscriptRows(JSON.stringify({
    type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: reply }] },
  }))
  const exchange = parseLedger('', [row('p1', 'prompt', 'Question'), ...rows]).threads.flatMap(thread => thread.exchanges)[0]!

  expect(exchange.gist).toBe('early')
  expect(exchange.thread).toBe('latest')
})

type SnapshotFixture = {
  v: number
  session: { id: string; harness: string; transcript: string; title?: string }
  exchanges: {
    n: number
    promptId: string
    finalId: string | null
    prompt: string
    gist: string
    thread?: string
    pending: boolean
    finalLast?: string
  }[]
  items: {
    id: string
    on: 'agent' | 'user' | 'done' | 'dropped'
    text: string
    n: number
    changedN: number
    history: { n: number; on?: 'agent' | 'user' | 'done' | 'dropped'; text?: string }[]
  }[]
  compactions: { n: number; trigger: 'auto' | 'manual'; preTokens: number; postTokens: number }[]
  titles: { n: number; title: string; by: 'auto' | 'agent' | 'you' }[]
}

const snapshotFixtures = [
  ['annotation-precedence', annotationPrecedence],
  ['filter-and-titles', filterAndTitles],
  ['kitchen-sink', kitchenSink],
  ['legacy-settlement', legacySettlement],
  ['replay-basics', replayBasics],
  ['state-transitions', stateTransitions],
  ['trailer-merging', trailerMerging],
  ['visible-text', visibleText],
] as unknown as [string, SnapshotFixture][]

for (const [name, snapshot] of snapshotFixtures) {
  test(`fromSnapshot restores pane state and round-trips ${name}`, async () => {
    const ledger = fromSnapshot(snapshot) as ReturnType<typeof parseLedger>
    const exchanges = ledger.threads.flatMap(thread => thread.exchanges)

    expect(ledger.title).toBe(snapshot.session.title ?? null)
    expect([ledger.count, ledger.lastN]).toEqual([
      snapshot.exchanges.length,
      snapshot.exchanges.at(-1)?.n ?? 0,
    ])

    const expectedThreads: { label: string; exchanges: number[] }[] = []
    for (const exchange of snapshot.exchanges) {
      const label = exchange.pending ? '(not yet in ledger)' : exchange.thread ?? ''
      const last = expectedThreads.at(-1)
      if (last?.label === label) last.exchanges.push(exchange.n)
      else expectedThreads.push({ label, exchanges: [exchange.n] })
    }
    expect(ledger.threads.map(thread => ({
      label: thread.label,
      exchanges: thread.exchanges.map(exchange => exchange.n),
    }))).toEqual(expectedThreads)

    expect(exchanges.map(exchange => [
      exchange.n,
      exchange.promptText,
      exchange.promptId,
      exchange.finalId,
      exchange.gist,
      exchange.thread,
      exchange.pending,
      exchange.finalLast,
    ])).toEqual(snapshot.exchanges.map(exchange => [
      exchange.n,
      exchange.prompt,
      exchange.promptId,
      exchange.finalId,
      exchange.gist,
      exchange.thread,
      exchange.pending,
      exchange.finalLast,
    ]))

    const promptIdAt = (n: number) => snapshot.exchanges.find(exchange => exchange.n === n)!.promptId
    const latestRaise = (item: SnapshotFixture['items'][number]) => {
      let raised = item.history[0]!
      let closed = false
      for (const event of item.history) {
        if (event.on === 'agent' || event.on === 'user') {
          if (closed) raised = event
          closed = false
        } else if (event.on) closed = true
      }
      return raised
    }
    const expectedOpen = snapshot.items
      .filter(item => item.on === 'agent' || item.on === 'user')
      .map(item => ({
        id: item.id,
        text: item.text,
        on: item.on as 'agent' | 'user',
        n: latestRaise(item).n,
        promptId: promptIdAt(latestRaise(item).n),
      }))
    expect(ledger.open).toEqual(expectedOpen)

    const expectedClosed = snapshot.items
      .filter(item => item.on === 'done' || item.on === 'dropped')
      .map(item => {
        const raised = latestRaise(item)
        const closedN = item.history.filter(event => event.on === 'done' || event.on === 'dropped').at(-1)!.n
        const closing = snapshot.exchanges.find(exchange => exchange.n === closedN)!
        return {
          id: item.id,
          text: item.text,
          n: raised.n,
          promptId: promptIdAt(raised.n),
          status: item.on as 'done' | 'dropped',
          closedN,
          closedPromptId: closing.promptId,
          ...(closing.finalId ? { closedFinalId: closing.finalId } : {}),
        }
      })
      .sort((a, b) => b.closedN - a.closedN || b.n - a.n)
    expect(ledger.closed).toEqual(expectedClosed)

    expect(ledger.compactions).toEqual(snapshot.compactions)
    expect(ledger.titles).toEqual(snapshot.titles)
    const exposedItems = (ledger as typeof ledger & { items?: unknown }).items
    if (exposedItems !== undefined) expect(exposedItems).toEqual(snapshot.items)

    expect(toSnapshot(ledger, [], snapshot.session.id, snapshot.session.transcript)).toEqual(snapshot)
  })
}
