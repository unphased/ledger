import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Annotation, Ledger, Thread } from '../types'
import { ledgerPath, parseFilteredRows, parseLedger, transcriptPath, TRANSCRIPT_FILTER } from './ledger'

const PANE = 'ledger'
const toggled = atom({ plugin: 'ledger', key: 'toggled' } as const, [])
const appliedTitle = atom({ plugin: 'ledger', key: 'appliedTitle' } as const, null)
const interactive = atom({ plugin: 'ledger', key: 'interactive' } as const, false)

// Transcript-derived data stays in memory; render hooks never access it through state APIs.
let currentLedger: Ledger | null = null
let loadVersion = 0

type ToolInput = Annotation & { action?: 'show' | 'amend'; n?: number }
type FileLine = Annotation & { v: number; n: number; prompt_id: string; final_id?: string | null }

async function pathFor($: EngineInterface) {
  return ledgerPath(
    {
      ledgerDir: await $.env.get('LEDGER_DIR'),
      xdgStateHome: await $.env.get('XDG_STATE_HOME'),
      home: await $.env.get('HOME'),
    },
    await $.session.id(),
  )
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

/** Reads the small annotation file and jq's bounded rows from Claude's transcript. */
async function load($: EngineInterface) {
  const version = ++loadVersion
  const [ledgerFile, transcript] = await Promise.all([pathFor($), transcriptFile($)])
  const [text, result] = await Promise.all([
    readFile($, ledgerFile),
    $.process.run(['jq', '-c', TRANSCRIPT_FILTER, transcript], { timeoutMs: 30_000 }).catch(() => null),
  ])
  if (version !== loadVersion) return

  const rows = parseFilteredRows(result?.stdout ?? '')
  const parsed = parseLedger(text, rows)
  currentLedger = parsed.count > 0 ? parsed : null
  // The snapshot is not $.state, so nothing redraws by itself.
  $.ui.invalidate('ui.render')
}

const clip = (text: string, width: number) =>
  text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`

const span = (thread: Thread) => {
  const first = thread.exchanges[0]!.n
  const last = thread.exchanges[thread.exchanges.length - 1]!.n
  return first === last ? `#${first}` : `#${first}–${last}`
}

/** The latest thread starts open, every other closed; a press flips one. */
const isOpen = (l: Ledger, thread: Thread, flipped: number[]) =>
  (thread === l.threads[l.threads.length - 1]!) !== flipped.includes(thread.exchanges[0]!.n)

async function reveal($: EngineInterface, n: number, messageId: string) {
  const moved = await $.ui.scroll({ to: { requestId: messageId } })
  if (moved.deny) $.ui.toast(`#${n} is not in the transcript (${moved.deny})`)
}

async function applyTitle<R extends { sessionTitle?: string }>($: EngineInterface, result: R): Promise<R> {
  const title = currentLedger?.title
  if (!title || title === (await read($, appliedTitle))) return result
  await update($, appliedTitle, () => title)
  return { ...result, sessionTitle: title }
}

export function stripLedgerTrailer(text: string) {
  const lines = text.split('\n')
  const visible = lines.filter(line => !/^\s*<!-- ledger .* -->\s*$/.test(line))
  return visible.length === lines.length ? text : visible.join('\n')
}

function replaceLine(text: string, line: FileLine) {
  const rows = text.split('\n')
  if (rows[rows.length - 1] === '') rows.pop()
  let found = -1
  for (let i = 0; i < rows.length; i++) {
    try {
      const value = JSON.parse(rows[i]!) as { prompt_id?: unknown }
      if (value.prompt_id === line.prompt_id) found = i
    } catch {
      // Preserve foreign and torn lines.
    }
  }
  if (found >= 0) rows[found] = JSON.stringify(line)
  else rows.push(JSON.stringify(line))
  return `${rows.join('\n')}\n`
}

function showLedger(l: Ledger) {
  const exchanges = l.threads.flatMap(thread => thread.exchanges)
  const rows = exchanges.map(exchange =>
    `#${exchange.n} ${exchange.promptId || '(no transcript id)'}${exchange.pending ? ` · pending: ${exchange.promptText ?? ''}` : exchange.gist ? ` · ${exchange.gist}` : ''}${exchange.thread ? ` · ${exchange.thread}` : ''}`,
  )
  if (l.title) rows.unshift(`Title: ${l.title}`)
  if (l.open.length) rows.push(`Open asks: ${l.open.map(ask => `${ask.id}: ${ask.text}`).join('; ')}`)
  return rows.join('\n') || 'No exchanges yet.'
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const isTopInteractive = e.isInteractive && e.surface !== null
    await update($, interactive, () => isTopInteractive)
    await $.command.register({ name: 'ledger', description: 'Show this session’s ledger beside the chat' })
    if (isTopInteractive) {
      await $.tool.register({
        name: 'ledger',
        description: 'Show or amend the session ledger; not for routine use.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['show', 'amend'] },
            n: { type: 'number' },
            gist: { type: 'string' },
            thread: { type: 'string' },
            asks: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] } },
            updates: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'status'] } },
            title: { type: 'string' },
          },
          required: ['action'],
        },
      })
    }
    await load($)
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    if (!(await read($, interactive)) || e.traits.includes('print') || e.traits.includes('teammate') || e.traits.includes('analysis')) return result
    const text = await readFile($, `${$.plugin.root}/INSTRUCTION.md`)
    if (!text) return result
    const section = { id: 'ledger:session-ledger', text, scope: 'session' as const }
    return { sections: [...result.sections.filter(item => item.id !== section.id), section] }
  })

  on('prompt.context', async ($, e, next) => {
    const result = await next(e)
    const open = currentLedger?.open ?? []
    if (!(await read($, interactive)) || open.length === 0) return result
    const text = `Open session asks; keep these ids stable:\n${open.map(ask => `${ask.id}: ${ask.text}`).join('\n')}`
    const block = { name: 'ledger:open-asks', text }
    return { ...result, blocks: [...result.blocks.filter(item => item.name !== block.name), block] }
  })

  on('command.run', { command: 'ledger' }, async ($, e) => {
    await load($)
    // A managed hook can end classic.UserPromptSubmit above every mod, so use /rename.
    if (e.args.trim() === 'title') {
      const title = currentLedger?.title
      if (!title) return { text: 'This ledger has no title yet.' }
      void $.command.run({ command: 'rename', args: title }).then(
        () => update($, appliedTitle, () => title),
        error => $.ui.toast(`/rename refused: ${String(error)}`),
      )
      return { text: `Renaming the session to “${title}”.` }
    }
    await $.ui.open({ id: PANE, title: 'Ledger', focus: true })
    return { text: 'Ledger pane opened.' }
  })

  on('tool.call', { tool: 'mcp__ledger__ledger' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: 'The ledger tool is for the main session.' }
    await load($)
    const input = e as unknown as ToolInput
    const current = currentLedger
    if (input.action === 'show') return { result: current ? showLedger(current) : 'No exchanges yet.' }
    if (input.action !== 'amend' || typeof input.n !== 'number' || !current) {
      return { result: 'Use action show, or amend an exchange by n.' }
    }
    const exchange = current.threads.flatMap(thread => thread.exchanges).find(item => item.n === input.n)
    if (!exchange || !exchange.promptId) return { result: `No exchange #${input.n} with a transcript id.` }
    const path = await pathFor($)
    const text = await readFile($, path)
    const annotation = { ...(exchange.annotation ?? {}) }
    for (const field of ['gist', 'thread', 'asks', 'updates', 'title'] as const) {
      if (input[field] !== undefined) Object.assign(annotation, { [field]: input[field] })
    }
    const line: FileLine = {
      v: 1,
      n: exchange.n,
      prompt_id: exchange.promptId,
      ...(exchange.finalId ? { final_id: exchange.finalId } : {}),
      ...annotation,
    }
    await $.fs.write(path, replaceLine(text, line))
    await load($)
    return { result: JSON.stringify(line) }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    await load($)
    return result
  })

  on('classic.UserPromptSubmit', async ($, e, next) => applyTitle($, await next(e)))
  on('classic.SessionStart', async ($, e, next) => applyTitle($, await next(e)))

  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) => {
    const text = stripLedgerTrailer(e.props.text)
    return text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
  })

  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    const l = currentLedger
    if (e.props.hasSurvey || !l) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const dropped = l.open.filter(ask => ask.isDropped).length
    return (
      <Box>
        <Text dimColor>
          ledger · {l.count} exchanges · {l.threads.length} threads · {l.open.length} open
          {dropped > 0 ? ` (${dropped} idle)` : ''}{' '}
        </Text>
        <Button key="open" label="open" onPress={() => void $.ui.open({ id: PANE, title: 'Ledger', focus: true })} />
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const l = currentLedger
    if (!l) return <Text dimColor>No ledger yet for this session.</Text>
    // This atom is unshaped: reading it cannot migrate or write state during render.
    const flipped = await read($, toggled)
    const width = e.props.bodyColumns
    const row = (key: string, label: string, onPress: () => void, dim = false) => (
      <Button key={key} plain label={clip(label, width)} dimColor={dim || undefined} onPress={onPress} />
    )

    return (
      <Box flexDirection="column">
        {l.title && <Text weight="bold">{clip(l.title, width)}</Text>}
        <Text dimColor>
          {l.count} exchanges · {l.threads.length} threads
        </Text>
        {l.open.length > 0 && <Text> </Text>}
        {l.open.length > 0 && <Text weight="bold">Open asks</Text>}
        {l.open.map(ask =>
          row(
            `ask:${ask.id}`,
            `${ask.isDropped ? '◌' : '○'} #${ask.n} ${ask.text}${ask.isDropped ? ` · idle ${l.lastN - ask.n}` : ''}`,
            () => void reveal($, ask.n, ask.promptId),
            ask.isDropped,
          ),
        )}
        <Text> </Text>
        <Text weight="bold">Threads</Text>
        {l.threads.flatMap(thread => {
          const first = thread.exchanges[0]!.n
          const header = row(
            `thread:${first}`,
            `${isOpen(l, thread, flipped) ? '▾' : '▸'} ${thread.label} ${span(thread)}`,
            () => void update($, toggled, list =>
              list.includes(first) ? list.filter(n => n !== first) : [...list, first],
            ),
          )
          if (!isOpen(l, thread, flipped)) return [header]
          return [
            header,
            ...thread.exchanges.map(exchange => {
              const label = exchange.pending ? exchange.promptText ?? '' : exchange.gist
              return row(
                `x:${exchange.n}`,
                `   #${exchange.n} ${label}`,
                () => void reveal($, exchange.n, exchange.promptId),
                exchange.pending,
              )
            }),
          ]
        })}
      </Box>
    )
  })
}
