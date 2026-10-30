import { expect, mock, test } from 'claude-code/testing'
import type { On, SessionStartInput } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { TRANSCRIPT_FILTER, type TranscriptRow } from './ledger'

const FILE = '/h/.local/state/ledger/s1.jsonl'
const CONFIG = '/cfg'
const TRANSCRIPT = `${CONFIG}/projects/-work-demo/s1.jsonl`
const line = (o: object) => JSON.stringify({ v: 1, ...o })
const LEDGER = [
  line({ n: 1, prompt_id: 'p1', gist: 'Kickoff', thread: 'Old', asks: [{ id: 'a', text: 'Clean worktrees' }] }),
  line({ n: 2, prompt_id: 'p2', gist: 'More old', thread: 'Old' }),
  line({ n: 6, prompt_id: 'p6', final_id: 'f6', gist: 'Design the ledger', thread: 'Now', title: 'Ledger work' }),
  line({ n: 7, prompt_id: 'p7', final_id: 'f7', gist: 'Build the mod', thread: 'Now', asks: [{ id: 'b', text: 'Ship it' }] }),
].join('\n')
const DEFAULT_ROWS: TranscriptRow[] = Array.from({ length: 7 }, (_, i) => [
  { uuid: `p${i + 1}`, kind: 'prompt' as const, text: `Prompt ${i + 1}` },
  { uuid: `f${i + 1}`, kind: 'assistant' as const, text: `Answer ${i + 1}` },
]).flat()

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

const stdout = (rows: TranscriptRow[]) => rows.map(row => JSON.stringify(row)).join('\n')

type StartOptions = {
  rows?: TranscriptRow[]
  transcripts?: Record<string, TranscriptRow[]>
  projectDirs?: string[]
  interactive?: boolean
  onTurnComplete?: (transcripts: Record<string, TranscriptRow[]>) => void
}

async function start(
  $: Engine,
  on: On,
  files: Record<string, string>,
  options: StartOptions = {},
) {
  const transcripts = options.transcripts ?? (options.rows ? { [TRANSCRIPT]: options.rows } : { [TRANSCRIPT]: DEFAULT_ROWS })
  const processCalls: { argv: readonly string[]; init?: { timeoutMs?: number } }[] = []
  const writes: string[] = []
  let sessionMessagesCalls = 0

  mock.env(on, { HOME: '/h', CLAUDE_CONFIG_DIR: CONFIG })
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/work/demo' }))
  on('fs.read', (_, e) => {
    if (e.path.endsWith('/INSTRUCTION.md')) return { value: '## Session ledger\nInstruction text from the plugin file.' }
    const text = files[e.path]
    return text === undefined ? { deny: 'missing' } : { value: text }
  })
  on('fs.exists', (_, e) => ({ value: Object.hasOwn(transcripts, e.path) }))
  on('fs.list', () => ({ value: (options.projectDirs ?? []).map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })) }))
  on('process.run', (_, e) => {
    processCalls.push({ argv: e.argv, init: e.init })
    const path = e.argv[3]
    const rows = path ? transcripts[path] : undefined
    return { value: { exitCode: rows ? 0 : 2, stdout: rows ? stdout(rows) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', () => ({ value: { command: 'ledger' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__ledger__ledger' } }))
  on('session.messages', () => {
    sessionMessagesCalls++
    return { value: [] as never }
  })
  on('fs.write', (_, e) => {
    writes.push(e.path)
    files[e.path] = e.text
    return { value: undefined }
  })
  on('prompt.compose', () => ({ sections: [] }))
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  on('turn.complete', (_, e) => {
    options.onTurnComplete?.(transcripts)
    return { text: e.answer }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.UserPromptSubmit', () => ({}))
  await ($.session as unknown as { start: (input: SessionStartInput) => Promise<unknown> }).start({
    cwd: '/work/demo',
    surface: 'terminal',
    isInteractive: options.interactive ?? true,
  })
  return { transcripts, processCalls, writes, get sessionMessagesCalls() { return sessionMessagesCalls } }
}

const texts = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) =>
  (await ui.findAll({ type: 'Button' })).map(b => b.text ?? '')

test('the pane lists open asks, collapses older threads and expands the latest', async ($, on) => {
  const started = await start($, on, { [FILE]: LEDGER })
  expect(started.processCalls[0]?.argv).toEqual(['jq', '-c', TRANSCRIPT_FILTER, TRANSCRIPT])
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /Ledger work/ }))?.text).toContain('Ledger work')
  const buttons = await texts(ui)
  expect(buttons.some(t => t.includes('#1') && t.includes('Clean worktrees') && t.startsWith('◌') && t.includes('idle 6'))).toBe(true)
  expect(buttons.some(t => t.includes('#7') && t.includes('Ship it'))).toBe(true)
  expect(buttons.some(t => t.includes('▸') && t.includes('Old'))).toBe(true)
  expect(buttons.some(t => t.includes('▾') && t.includes('Now'))).toBe(true)
  expect(buttons.some(t => t.includes('Build the mod'))).toBe(true)
  expect(buttons.some(t => t.includes('More old'))).toBe(false)
  await ui.unmount()
})

test('pressing a collapsed thread expands it', async ($, on) => {
  await start($, on, { [FILE]: LEDGER })
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'thread:1' })

  const expanded = await texts(ui)
  expect(expanded.some(t => t.includes('More old'))).toBe(true)
  await ui.unmount()
})

test('without a transcript or ledger file the pane says so', async ($, on) => {
  await start($, on, {}, { transcripts: {} })
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /No ledger yet/ }))?.text).toContain('No ledger yet')
  await ui.unmount()
})

test('pending transcript prompts render dimly with their first line as a clickable row', async ($, on) => {
  await start($, on, {}, {
    rows: [{ uuid: 'pending-1', kind: 'prompt', text: 'First line\nsecond line' }],
  })
  const ui = await $.ui.mount(PANE)
  const pending = await ui.find({ type: 'Button', key: 'x:1' })

  expect(pending?.text).toContain('First line')
  expect(pending?.props.dimColor).toBe(true)
  expect(pending?.props.key).toBe('x:1')
  await ui.unmount()
})

test('turn.complete reloads transcript trailers without appending them to the ledger file', async ($, on) => {
  const trailer = '<!-- ledger {"gist":"Add regression tests","thread":"Testing","asks":[{"id":"add-tests","text":"Add tests"}],"updates":[{"id":"old-ask","status":"done"}],"title":"Testing"} -->'
  const files: Record<string, string> = {
    [FILE]: line({ n: 1, prompt_id: 'older-prompt', gist: 'Earlier request', thread: 'Earlier', asks: [{ id: 'add-tests', text: 'Different ask' }] }),
  }
  const rows: TranscriptRow[] = [
    { uuid: 'older-prompt', kind: 'prompt', text: 'Older request' },
    { uuid: 'older-reply', kind: 'assistant', text: 'Earlier answer' },
    { uuid: 'prompt-uuid', kind: 'prompt', text: 'Please add tests' },
    { uuid: 'reply-uuid', kind: 'assistant', text: 'Tests added' },
  ]
  const started = await start($, on, files, {
    rows,
    onTurnComplete: transcripts => {
      transcripts[TRANSCRIPT] = [...rows.slice(0, -1), { uuid: 'reply-uuid', kind: 'assistant', text: `Tests added\n${trailer}` }]
    },
  })
  const complete = (answer: string, agentId?: string) =>
    $.turn.complete({ answer, isAborted: false, reason: 'answer', turnId: 't1', durationMs: 1, agentId } as never)

  await complete(`Done.\n${trailer}`)
  const ui = await $.ui.mount(PANE)
  expect((await texts(ui)).some(text => text.includes('Add regression tests'))).toBe(true)
  await ui.unmount()
  const shown = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'show' } as never)
  expect(JSON.stringify(shown)).toContain('Add regression tests')
  expect(files[FILE]).toBe(line({ n: 1, prompt_id: 'older-prompt', gist: 'Earlier request', thread: 'Earlier', asks: [{ id: 'add-tests', text: 'Different ask' }] }))
  expect(started.writes).toEqual([])
  expect(started.sessionMessagesCalls).toBe(0)

  const before = files[FILE]
  await complete('No trailer here.')
  expect(files[FILE]).toBe(before)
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

test('prompt.context re-adds the open ask ids', async ($, on) => {
  await start($, on, { [FILE]: line({ n: 1, prompt_id: 'p1', gist: 'Start', thread: 'T', asks: [{ id: 'keep-id', text: 'Keep this open' }] }) })
  const context = await $.prompt.context({ blocks: [] })

  expect(context.blocks.find(block => block.name === 'ledger:open-asks')?.text).toContain('keep-id: Keep this open')
})

test('the ledger tool shows open asks and amends a matching exchange', async ($, on) => {
  const files = { [FILE]: LEDGER }
  await start($, on, files)

  const shown = await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'show' } as never)
  expect(JSON.stringify(shown)).toContain('b: Ship it')

  await $.tool.call({ tool: 'mcp__ledger__ledger', action: 'amend', n: 7, gist: 'Improve the mod' } as never)
  const lines = files[FILE]!.trim().split('\n').map(text => JSON.parse(text) as Record<string, unknown>)
  expect(lines[lines.length - 1]).toMatchObject({
    n: 7,
    prompt_id: 'p7',
    final_id: 'f7',
    gist: 'Improve the mod',
    thread: 'Now',
    asks: [{ id: 'b', text: 'Ship it' }],
  })
})

test('/ledger reloads the latest transcript before opening its pane', async ($, on) => {
  const first = [{ uuid: 'p1', kind: 'prompt' as const, text: 'Before reload' }]
  const started = await start($, on, {}, { rows: first })
  started.transcripts[TRANSCRIPT] = [...first, { uuid: 'p2', kind: 'prompt', text: 'Freshly loaded prompt' }]

  await $.command.run({ command: 'ledger', args: '' } as never)
  const ui = await $.ui.mount(PANE)
  expect((await texts(ui)).some(text => text.includes('Freshly loaded prompt'))).toBe(true)
  expect(started.processCalls).toHaveLength(2)
  await ui.unmount()
})

test('transcript lookup falls back to a session file in another project directory', async ($, on) => {
  const fallback = `${CONFIG}/projects/-old-work-dir/s1.jsonl`
  const started = await start($, on, {}, {
    transcripts: { [fallback]: [{ uuid: 'fallback-prompt', kind: 'prompt', text: 'Found through fallback' }] },
    projectDirs: ['-work-demo', '-old-work-dir'],
  })
  expect(started.processCalls[0]!.argv[3]).toBe(fallback)
  expect(started.processCalls[0]!.argv[0]).toBe('jq')
  expect(started.processCalls[0]!.argv[2]).toBe(TRANSCRIPT_FILTER)

  const ui = await $.ui.mount(PANE)
  expect((await texts(ui)).some(text => text.includes('Found through fallback'))).toBe(true)
  await ui.unmount()
})

test('headless sessions do not compose the ledger section', async ($, on) => {
  await start($, on, {}, { interactive: false })
  const result = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: ['print'] })
  expect(result.sections.some(section => section.text.includes('## Session ledger'))).toBe(false)
})

test('the ledger title is applied once, on the next prompt', async ($, on) => {
  await start($, on, { [FILE]: LEDGER })

  const first = await $.classic.UserPromptSubmit({ prompt: 'hi' } as never)
  const second = await $.classic.UserPromptSubmit({ prompt: 'again' } as never)

  expect(first?.sessionTitle).toBe('Ledger work')
  expect(second?.sessionTitle).toBeUndefined()
})
