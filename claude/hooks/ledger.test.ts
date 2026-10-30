import { expect, test } from 'claude-code/testing'

import { DROPPED_AFTER, ledgerPath, parseFilteredRows, parseLedger, parseTranscriptRows, transcriptPath } from './ledger'

const line = (o: object) => JSON.stringify({ v: 1, ...o })
const row = (uuid: string, kind: 'prompt' | 'assistant', text: string) => ({ uuid, kind, text })

const transcript = [
  { type: 'user', uuid: 'p1', isSidechain: false, message: { role: 'user', content: 'First request' } },
  { type: 'assistant', uuid: 'f1', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'Thinking' }, { type: 'text', text: ' first answer' }] } },
  { type: 'user', uuid: 'meta', isMeta: true, message: { role: 'user', content: 'injected' } },
  { type: 'user', uuid: 'summary', isCompactSummary: true, message: { role: 'user', content: 'summary' } },
  { type: 'user', uuid: 'side', isSidechain: true, message: { role: 'user', content: 'sidechain' } },
  { type: 'user', uuid: 'notify', message: { role: 'user', content: '<task-notification>done</task-notification>' } },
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

  expect(rows.map(({ uuid, kind, text }) => [uuid, kind, text.length, text.slice(0, 24)])).toEqual([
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
    '{torn',
    JSON.stringify({ uuid: 'a1', kind: 'unknown', text: 'Nope' }),
  ].join('\n'))).toEqual([{ uuid: 'p1', kind: 'prompt', text: 'Question' }])
})

test('transcript rows derive exchanges, final UUIDs, and pending prompt labels', async () => {
  const rows = [
    row('p1', 'prompt', 'First request\nsecond line'),
    row('a1', 'assistant', 'First answer'),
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
  expect(exchanges[2]!.promptText).toBe('Still pending')
  expect(ledger.threads.map(thread => thread.label)).toEqual(['(not yet in ledger)'])
})

test('latest matching file annotation wins over transcript trailers; unknown ids are dropped', async () => {
  const trailer = (gist: string, thread: string) => `<!-- ledger ${JSON.stringify({ gist, thread })} -->`
  const rows = [
    row('p1', 'prompt', 'First'),
    row('a1', 'assistant', `Draft ${trailer('early', 'Early')}`),
    row('a2', 'assistant', `Final ${trailer('latest trailer', 'Trailer thread')}`),
    row('p2', 'prompt', 'Second'),
    row('a3', 'assistant', `Second answer ${trailer('from trailer', 'Trailer thread')}`),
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

test('file annotations replay asks and titles; old asks become dropped', async () => {
  const lines = [
    line({ prompt_id: 'p1', gist: '', thread: 'T', asks: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], title: 'First' }),
    line({ prompt_id: 'p2', gist: '', thread: 'T', updates: [{ id: 'a', status: 'done' }], title: 'Latest' }),
  ]
  for (let n = 3; n <= 1 + DROPPED_AFTER; n++) {
    lines.push(line({ prompt_id: `p${n}`, thread: 'T', asks: n === 3 ? [{ id: 'c', text: 'C' }] : [] }))
  }
  const ledger = parseLedger(lines.join('\n'), Array.from({ length: 1 + DROPPED_AFTER }, (_, i) => row(`p${i + 1}`, 'prompt', `Prompt ${i + 1}`)))

  expect(ledger.title).toBe('Latest')
  expect(ledger.open.map(ask => [ask.id, ask.n, ask.isDropped])).toEqual([
    ['b', 1, true],
    ['c', 3, false],
  ])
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

test('the ledger and transcript paths follow their respective config roots', async () => {
  expect(ledgerPath({ ledgerDir: '/l', xdgStateHome: '/x', home: '/h' }, 's')).toBe('/l/s.jsonl')
  expect(ledgerPath({ xdgStateHome: '/x', home: '/h' }, 's')).toBe('/x/ledger/s.jsonl')
  expect(ledgerPath({ home: '/h' }, 's')).toBe('/h/.local/state/ledger/s.jsonl')
  expect(transcriptPath({ configDir: '/cfg' }, '/Users/a/b_c', 's')).toBe('/cfg/projects/-Users-a-b-c/s.jsonl')
  expect(transcriptPath({ home: '/h' }, '/', 's')).toBe('/h/.claude/projects/-/s.jsonl')
})
