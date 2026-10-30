import type { Annotation, Exchange, Ledger, OpenAsk, Thread } from '../types'

/** An ask still open this many exchanges after the one that raised it reads as dropped. */
export const DROPPED_AFTER = 5

/** jq emits only the bounded, display-ready rows needed from Claude's JSONL transcript. */
export const TRANSCRIPT_FILTER = `
def text_blocks: [.message.content[]? | select(.type == "text") | .text | strings] | join("");
def has_text: (.message.content | type) == "array" and any(.message.content[]?; .type == "text" and (.text | type) == "string");
def has_attachment: (.message.content | type) == "array" and any(.message.content[]?; .type == "image" or .type == "document");
def has_tool_result: (.message.content | type) == "array" and any(.message.content[]?; .type == "tool_result");
def body: if (.message.content | type) == "string" then .message.content elif (.message.content | type) == "array" then text_blocks else "" end;
def ignored_prompt: startswith("<task-notification>") or startswith("<system-reminder>") or startswith("<local-command") or startswith("<command-") or startswith("<bash-");
if .type == "user" and (.uuid | type) == "string" and .message.role == "user" and
   ((.isMeta // false) | not) and ((.isCompactSummary // false) | not) and ((.isSidechain // false) | not) and
   (((.message.content | type) == "string") or has_text or has_attachment) and (has_tool_result | not)
then body as $text | if ($text | gsub("^\\s+|\\s+$"; "")) == "" then {uuid, kind: "prompt", text: "[attachment]"} elif ($text | ignored_prompt) then empty else {uuid, kind: "prompt", text: $text[0:300]} end
elif .type == "assistant" and (.uuid | type) == "string" and .message.role == "assistant" and ((.isSidechain // false) | not) and has_text
then {uuid, kind: "assistant", text: (text_blocks[-1500:])}
else empty end
`.trim()

/** Transcript shape condensed to the fields the ledger uses. */
export type TranscriptRow = {
  uuid: string
  kind: 'prompt' | 'assistant'
  text: string
}

function clipChars(text: string, width: number) {
  return [...text].slice(0, width).join('')
}

function lastChars(text: string, width: number) {
  return [...text].slice(-width).join('')
}

function recordRow(value: unknown): TranscriptRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const message = record.message
  if (typeof record.uuid !== 'string' || typeof message !== 'object' || message === null || Array.isArray(message)) return null
  const content = (message as { content?: unknown; role?: unknown }).content
  const role = (message as { role?: unknown }).role
  if (record.type === 'user' && role === 'user' && !record.isMeta && !record.isCompactSummary && !record.isSidechain) {
    let text = ''
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      if (content.some(block => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_result')) return null
      const blocks = content as { type?: unknown; text?: unknown }[]
      const textBlocks = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
      const hasAttachment = blocks.some(block => block?.type === 'image' || block?.type === 'document')
      if (textBlocks.length === 0 && !hasAttachment) return null
      text = textBlocks.map(block => block.text as string).join('')
    } else return null
    if (/^(?:<task-notification>|<system-reminder>|<local-command|<command-|<bash-)/.test(text)) return null
    return { uuid: record.uuid, kind: 'prompt', text: text.trim() ? clipChars(text, 300) : '[attachment]' }
  }
  if (record.type === 'assistant' && role === 'assistant' && !record.isSidechain && Array.isArray(content)) {
    const textBlocks = (content as { type?: unknown; text?: unknown }[])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
    if (textBlocks.length > 0) return { uuid: record.uuid, kind: 'assistant', text: lastChars(textBlocks.map(block => block.text as string).join(''), 1500) }
  }
  return null
}

/** Parses copy-shaped JSONL fixtures using the same row rules as TRANSCRIPT_FILTER. */
export function parseTranscriptRows(text: string): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const row = recordRow(JSON.parse(raw))
      if (row) rows.push(row)
    } catch {
      // A torn transcript line is not a row.
    }
  }
  return rows
}

/** Parses jq's one-small-object-per-line output, tolerating a truncated last row. */
export function parseFilteredRows(text: string): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const value: unknown = JSON.parse(raw)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const row = value as Record<string, unknown>
      if (typeof row.uuid === 'string' && typeof row.text === 'string' && (row.kind === 'prompt' || row.kind === 'assistant')) {
        rows.push({ uuid: row.uuid, kind: row.kind, text: row.text })
      }
    } catch {
      // A truncated final output row is not usable.
    }
  }
  return rows
}

/** The Claude transcript file for the session's current working directory. */
export function transcriptPath(env: { configDir?: string; home?: string }, cwd: string, sessionId: string): string {
  const configDir = env.configDir || `${env.home ?? ''}/.claude`
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-')
  return `${configDir}/projects/${slug}/${sessionId}.jsonl`
}

/** One line of `ledger/<session-id>.jsonl`; the most recent matching line wins. */
type Line = Annotation & {
  n?: number
  prompt_id: string
  final_id?: string | null
}

const isLine = (value: unknown): value is Line => {
  if (typeof value !== 'object' || value === null) return false
  const line = value as Line
  return typeof line.prompt_id === 'string'
}

function linesFrom(text: string): Map<string, Line> {
  const byPrompt = new Map<string, Line>()
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const value: unknown = JSON.parse(raw)
      if (isLine(value)) byPrompt.set(value.prompt_id, value)
    } catch {
      // A torn or foreign line: skip it.
    }
  }
  return byPrompt
}

function annotationOf(value: Record<string, unknown>): Annotation {
  return {
    ...(typeof value.gist === 'string' ? { gist: value.gist } : {}),
    ...(typeof value.thread === 'string' ? { thread: value.thread } : {}),
    ...(Array.isArray(value.asks)
      ? { asks: value.asks.filter((ask): ask is { id: string; text: string } =>
        typeof ask === 'object' && ask !== null && typeof (ask as { id?: unknown }).id === 'string' && typeof (ask as { text?: unknown }).text === 'string') }
      : {}),
    ...(Array.isArray(value.updates)
      ? { updates: value.updates.filter((update): update is { id: string; status: string } =>
        typeof update === 'object' && update !== null && typeof (update as { id?: unknown }).id === 'string' && typeof (update as { status?: unknown }).status === 'string') }
      : {}),
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
  }
}

function trailerOf(rows: readonly TranscriptRow[]): Annotation | null {
  let last: Annotation | null = null
  for (const row of rows) {
    if (row.kind !== 'assistant') continue
    const matches = [...row.text.matchAll(/<!-- ledger ([^\r\n]*?) -->/g)]
    const match = matches[matches.length - 1]
    if (!match) continue
    try {
      const value: unknown = JSON.parse(match[1]!)
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        last = annotationOf(value as Record<string, unknown>)
      }
    } catch {
      // Ignore malformed trailer JSON.
    }
  }
  return last
}

function threadsOf(exchanges: Exchange[]): Thread[] {
  const threads: Thread[] = []
  for (const exchange of exchanges) {
    const label = exchange.pending ? '(not yet in ledger)' : exchange.thread ?? ''
    const last = threads[threads.length - 1]
    if (last?.label === label) last.exchanges.push(exchange)
    else threads.push({ label, exchanges: [exchange] })
  }
  return threads
}

function replay(exchanges: Exchange[], lastN: number): Pick<Ledger, 'open' | 'title'> {
  const open = new Map<string, Omit<OpenAsk, 'isDropped'>>()
  let title: string | null = null
  for (const exchange of exchanges) {
    const annotation = exchange.annotation
    for (const ask of annotation?.asks ?? []) {
      open.set(ask.id, { id: ask.id, text: ask.text, n: exchange.n, promptId: exchange.promptId })
    }
    for (const update of annotation?.updates ?? []) open.delete(update.id)
    if (annotation?.title) title = annotation.title
  }
  return {
    title,
    open: [...open.values()].map(ask => ({ ...ask, isDropped: lastN - ask.n >= DROPPED_AFTER })),
  }
}

/** Derives one exchange per prompt row; unmatched file lines never enter the display. */
export function parseLedger(text: string, rows: readonly TranscriptRow[] = []): Ledger {
  const byPrompt = linesFrom(text)
  const exchanges: Exchange[] = []
  let carriedThread = ''
  let promptIndex = 0

  for (let i = 0; i < rows.length; i++) {
    const prompt = rows[i]!
    if (prompt.kind !== 'prompt') continue
    promptIndex++
    const exchangeRows: TranscriptRow[] = []
    let finalId: string | null = null
    for (let j = i + 1; j < rows.length && rows[j]!.kind !== 'prompt'; j++) {
      const candidate = rows[j]!
      exchangeRows.push(candidate)
      if (candidate.kind === 'assistant') finalId = candidate.uuid
    }

    const fileLine = byPrompt.get(prompt.uuid)
    const trailer = trailerOf(exchangeRows)
    const annotation = fileLine ? annotationOf(fileLine) : trailer ?? {}
    if (Object.prototype.hasOwnProperty.call(annotation, 'thread')) carriedThread = annotation.thread ?? ''
    const thread = Object.prototype.hasOwnProperty.call(annotation, 'thread') ? annotation.thread : carriedThread
    const promptText = prompt.text.split(/\r?\n/, 1)[0] ?? ''
    exchanges.push({
      n: promptIndex,
      promptId: prompt.uuid,
      finalId,
      gist: annotation.gist ?? '',
      thread,
      annotation,
      pending: !fileLine && trailer === null,
      promptText,
    })
  }

  const lastN = exchanges.length
  const state = replay(exchanges, lastN)
  return { ...state, count: exchanges.length, lastN, threads: threadsOf(exchanges) }
}

type LedgerEnv = { ledgerDir?: string; xdgStateHome?: string; home?: string }

export function ledgerPath(env: LedgerEnv, sessionId: string): string {
  const root = env.ledgerDir || (env.xdgStateHome ? `${env.xdgStateHome}/ledger` : `${env.home ?? ''}/.local/state/ledger`)
  return `${root}/${sessionId}.jsonl`
}
